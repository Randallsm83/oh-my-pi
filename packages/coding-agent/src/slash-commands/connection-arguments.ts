import { getSSHConfigPath } from "@oh-my-pi/pi-utils";
import type { SecurityDispositionStatus } from "../security/contracts";
import { readSSHConfigFile, validateHostName } from "../ssh/config-writer";
import { type ArgumentCompleter, completeChoices, completeOptions, completeScopedNames } from "./argument-completion";
import type { ConfigScope } from "./helpers/parse";

const CREDENTIAL = { "--credential": "<id>" };
const PLAN_OPTIONS = {
	...CREDENTIAL,
	"--path": "<path>",
	"--exclude": "<path>",
	"--working-tree": true,
	"--diff": "<base> <head>",
	"--knowledge-base": "<path>",
	"--output": "<path>",
	"--archive-existing": true,
} as const;
const PLAN_TARGETS = [["--working-tree", "--diff"]];
const REPEATABLE_PATHS = ["--path", "--exclude", "--knowledge-base"];
const CLOUD_VERBS = ["scans", "start", "status", "pull"];
const CLOUD_START_OPTIONS = {
	...CREDENTIAL,
	"--repo-id": "<id>",
	"--repo-url": "<url>",
	"--environment": "<id>",
	"--lookback": ["all"],
};
const EXPORT_OPTIONS = { "--output": "<path>", "--format": ["bundle", "sarif", "report"] };
const DISPOSITIONS: SecurityDispositionStatus[] = ["open", "false_positive", "accepted_risk", "fixed", "wont_fix"];

const SCOPE = { "--scope": ["project", "user"] };
const SSH_ADD_OPTIONS = {
	"--host": "<host>",
	"--user": "<user>",
	"--port": "<port>",
	"--key": "<keyPath>",
	"--desc": "<description>",
	"--compat": true,
	...SCOPE,
} as const;
const MCP_ADD_OPTIONS = {
	...SCOPE,
	"--url": "<url>",
	"--transport": ["http", "sse"],
	"--token": "<token>",
	"--": true,
} as const;
const MCP_TRANSPORT_CONFLICTS = [
	["--", "--url"],
	["--", "--transport"],
	["--", "--token"],
];

async function sshHostNames(scope: ConfigScope): Promise<string[]> {
	try {
		const { hosts } = await readSSHConfigFile(getSSHConfigPath(scope));
		if (!hosts || typeof hosts !== "object" || Array.isArray(hosts)) return [];
		return Object.keys(hosts).filter(name => !name.startsWith("-") && !validateHostName(name));
	} catch {
		// One unreadable scope must not hide the other's removable aliases.
		return [];
	}
}

export const connectionArguments: Record<string, ArgumentCompleter> = {
	security(input) {
		const { args } = input;
		switch (args[0]?.toLowerCase()) {
			case "plan":
			case "scan":
				// A saved plan ID replaces all options. --diff consumes two revisions, not one.
				if ((args[1] && !args[1].startsWith("--")) || args.at(-2) === "--diff") return null;
				return completeOptions(input, PLAN_OPTIONS, PLAN_TARGETS, REPEATABLE_PATHS);
			case "cloud": {
				const operation = args[1]?.toLowerCase();
				if (!operation) return completeChoices(input, CLOUD_VERBS);
				if (!CLOUD_VERBS.includes(operation)) return null;
				return completeOptions(input, operation === "start" ? CLOUD_START_OPTIONS : CREDENTIAL);
			}
			case "export":
				return args.length >= 2 ? completeOptions(input, EXPORT_OPTIONS) : null;
			case "disposition":
				return args.length === 3 ? completeChoices(input, DISPOSITIONS) : null;
			default:
				return null;
		}
	},
	async ssh(input) {
		const verb = input.args[0]?.toLowerCase();
		const name = input.args[1];
		if (verb !== "add" && verb !== "remove" && verb !== "rm") return null;
		if (verb !== "add" && input.args.length === 1 && !input.word.startsWith("-")) {
			const [project, user] = await Promise.all([sshHostNames("project"), sshHostNames("user")]);
			return completeScopedNames(input, project, user);
		}
		if (!name || name.startsWith("-")) return null;
		return completeOptions(input, verb === "add" ? SSH_ADD_OPTIONS : SCOPE);
	},
	mcp(input) {
		const verb = input.args[0]?.toLowerCase();
		const name = input.args[1];
		const hasName = name && !name.startsWith("-");
		if (verb === "remove" || verb === "rm") return hasName ? completeOptions(input, SCOPE) : null;
		if (verb !== "add") return null;
		// Only --scope applies to the interactive wizard without a server name.
		if (!hasName) return completeOptions(input, SCOPE);
		return completeOptions(input, MCP_ADD_OPTIONS, MCP_TRANSPORT_CONFLICTS);
	},
};
