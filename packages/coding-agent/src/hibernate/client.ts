import { logger } from "@oh-my-pi/pi-utils";
import { hasResidentShell } from "../exec/bash-executor";
import { dapSessionManager } from "../dap/session";
import type { InteractiveMode } from "../modes/interactive-mode";
import { resolveCliEntryCmd } from "../subprocess/worker-client";
import { listTabs } from "../tools/browser/tab-supervisor";
import { hasComputerSessions } from "../tools/computer/owner-state";
import { buildResumeArgv } from "../utils/program-resume";
import { bindExtensionIdle, extensionsBlocker, initExtensionsClient, prepareExtensions } from "./extensions-client";
import { cancelJournal, commitJournal, initJournalClient, prepareJournal } from "./journal-client";
import { initJsClient, jsBlocker, prepareJsClient } from "./js-client";
import { attachClient, type Channel, type Checkpoint, type Frame, Link, setParking } from "./link";
import { initMeshClient, meshBlocker } from "./mesh-client";
import { initPythonClient, preparePythonClient, pythonBlocker } from "./python-client";
import { terminalBusy } from "./terminal";

export async function startClient(): Promise<void> {
	if (!process.connected || !process.send) throw new Error("Missing console supervisor");
	const link = new Link(frame => process.send!(frame));
	process.on("message", (frame: Frame) => void link.receive(frame));
	process.once("disconnect", () => link.disconnect());
	attachClient(link, (await link.call("boot")) as Checkpoint | undefined);
	initJournalClient(link);
	initPythonClient(link);
	initJsClient(link);
	initMeshClient(link);
	initExtensionsClient(link);
	await Promise.all([prepareJsClient(), preparePythonClient()]);
}

/** `shown` reasons last until the user acts, so the tab says why it stays awake. */
function blocker(mode: InteractiveMode): { reason: string; shown?: true } | undefined {
	const { composer, session, shell, sessionManager: manager } = mode;
	if (!mode.isInitialized || !mode.initialChatRendered || !mode.onInputCallback || terminalBusy())
		return { reason: "input" };
	if (mode.shutdownRequested || mode.isShuttingDown || session.isDisposed || mode.hasLiveInteractiveWork)
		return { reason: "busy" };
	if (session.isSessionTransitioning || mode.viewSession !== session || manager.isOwnedElsewhere())
		return { reason: "session" };
	if (session.reloadWouldWait) return { reason: "reload" };
	if (
		composer.text().length ||
		composer.pendingImages.length ||
		composer.pendingAudios.length ||
		composer.waitingForAttachments()
	)
		return { reason: "draft" };
	if (
		shell.overlays.open() ||
		mode.editorAreaDialogOpen() ||
		composer.completing() ||
		shell.focused() !== composer.field
	)
		return { reason: "overlay" };
	if (mode.approvalOwnsComposer || mode.composerOwner || mode.getPendingPlanReview()) return { reason: "approval" };
	if (mode.hasPendingSubmission() || session.hasAdmittedSubmission || mode.locallySubmittedUserSignatures.size)
		return { reason: "submission" };
	if (mode.bashRun || mode.pythonRun || session.hasPendingBashMessages || session.hasPendingPythonMessages)
		return { reason: "command" };
	if (
		mode.working ||
		mode.streaming ||
		mode.pendingTools.size ||
		session.isBusyForSnapshot ||
		session.isRunActive ||
		session.isAborting
	)
		return { reason: "turn" };
	if (
		mode.yieldCompaction ||
		mode.compactionQueuedMessages.length ||
		session.queuedMessageCount ||
		session.ircWakesPending
	)
		return { reason: "queue" };
	if (mode.loopModeEnabled || mode.goalModeEnabled || session.scheduledPrompts.prompts.length)
		return { reason: "scheduled" };
	if (mode.hasActiveBtw() || mode.hasActiveOmfg() || mode.hasActiveCleanse() || session.isReviewRunning)
		return { reason: "side task" };
	const jobs = session.asyncJobManager;
	if (jobs && (jobs.getRunningJobs().length || jobs.hasPendingDeliveries())) return { reason: "job" };
	if (session.hasPendingWake || session.hasWakeAfterTurn()) return { reason: "wake" };
	if (hasResidentShell()) return { reason: "persistent shell state", shown: true };
	if (hasComputerSessions() || listTabs().length) return { reason: "active computer or browser session" };
	if (dapSessionManager.listSessions().length) return { reason: "debug session", shown: true };
	const worker =
		pythonBlocker() ?? jsBlocker(manager.getSessionId(), manager.getSessionFile(), manager.getCwd()) ?? meshBlocker();
	if (worker) return { reason: worker };
	const extension = extensionsBlocker();
	if (extension) return { reason: extension, shown: true };
}

export async function admitParking(link: Channel, mode: InteractiveMode): Promise<void> {
	bindExtensionIdle(() => {
		const { session } = mode;
		return (
			!!mode.onInputCallback &&
			!mode.hasPendingSubmission() &&
			!mode.isShuttingDown &&
			!session.hasAdmittedSubmission &&
			!session.isBusyForSnapshot &&
			!session.isRunActive &&
			!session.isSessionTransitioning &&
			!session.queuedMessageCount &&
			!session.ircWakesPending &&
			!session.hasPendingWake
		);
	});
	await mode.session.loadDeferredExtensions();
	let lastWarning: string | undefined;
	let lastFailure: string | undefined;
	link.handle("park", async () => {
		const { session, sessionManager: manager } = mode;
		const file = manager.getSessionFile();
		// A tab with no saved conversation has nothing to restore; parking it would leave an empty session file.
		if (
			!file ||
			!manager.isSessionOnDisk() ||
			!mode.onInputCallback ||
			session.isSessionTransitioning ||
			session.hasPendingDeferredExtensions
		)
			return;
		let committed = false;
		try {
			const blocked = blocker(mode);
			if (blocked) {
				const { reason, shown } = blocked;
				logger.debug("Idle session staying awake", { reason });
				if (shown && reason !== lastWarning) {
					mode.showStatus(`Staying awake: ${reason}`, { key: "hibernation" });
					lastWarning = reason;
				}
				return;
			}
			lastWarning = undefined;
			await mode.waitForSubmissionDispatches();
			if (blocker(mode)) return;
			await prepareExtensions();
			if (blocker(mode) || manager !== mode.sessionManager || file !== manager.getSessionFile()) return;
			await manager.flush();
			const journal: Checkpoint = {
				file,
				id: manager.getSessionId(),
				cwd: manager.getCwd(),
				leaf: manager.getLeafId(),
			};
			await prepareJournal(manager);
			if (
				blocker(mode) ||
				session !== mode.session ||
				manager !== mode.sessionManager ||
				file !== manager.getSessionFile() ||
				journal.id !== manager.getSessionId() ||
				journal.cwd !== manager.getCwd() ||
				journal.leaf !== manager.getLeafId()
			)
				return;
			// Keep the profile and configuration, not the original prompt, one-shot selectors or unfinished runs.
			const cmd = buildResumeArgv(undefined, journal.cwd, { baseCmd: [...resolveCliEntryCmd(), "--resume", file] });
			setParking(true);
			committed = (await link.call("commit", { journal, cmd })) === true;
		} catch (error) {
			const failure = String(error);
			// The same refusal would otherwise add a transcript line every idle period.
			if (failure !== lastFailure) mode.showWarning(`Could not hibernate: ${failure}`);
			lastFailure = failure;
		} finally {
			if (!committed) {
				setParking(false);
				cancelJournal();
			}
		}
		if (!committed) return;
		commitJournal();
		await mode.retireForIdle();
	});
	await link.call("ready");
}
