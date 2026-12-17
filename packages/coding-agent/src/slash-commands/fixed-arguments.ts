import { parseLoopArgs } from "../modes/loop-limit";
import { type ArgumentCompleter, completeChoices, completeOptions } from "./argument-completion";

const cleanseFlags = {
	"--all": true,
	"--tests": true,
	"--agents": "<count>",
	"--model": "<model>",
	"-a": true,
	"-t": true,
	"-n": "<count>",
	"-m": "<model>",
} as const;

export const fixedArguments: Record<string, ArgumentCompleter> = {
	cleanse: input => {
		if (!input.word && input.args.length && !input.args.at(-1)?.startsWith("-")) return null;
		return completeOptions(input, cleanseFlags, [
			["--all", "-a"],
			["--tests", "-t"],
			["--agents", "-n"],
			["--model", "-m"],
		]);
	},
	loop: input => {
		const parsed = parseLoopArgs(input.before);
		if (typeof parsed === "string" || parsed.condition || parsed.prompt) return null;
		return completeOptions(input, { "--while": "<command>", "--until": "<command>" }, [["--while", "--until"]]);
	},
	stats: input =>
		completeOptions(input, { "--port": "<port>", "--host": "<host>", "-p": "<port>" }, [["--port", "-p"]]),
	handoff: input => (input.args.length || input.after.length ? null : completeChoices(input, ["--local"])),
	export: input => completeOptions(input, { "--themes": true }),
	copy: input =>
		input.args.length || input.after.length
			? null
			: completeChoices(input, ["code", "cmd", "link", "local", "command", "url"]),
	open: input => (input.args.length || input.after.length ? null : completeChoices(input, ["link", "url"])),
	advisor: input =>
		input.args.length === 1 && input.args[0].toLowerCase() === "dump" ? completeChoices(input, ["raw"]) : null,
	goal: input =>
		input.args.length === 1 && input.args[0].toLowerCase() === "budget" ? completeChoices(input, ["off"]) : null,
	sampling: input =>
		input.args.length === 1 && input.subcommands?.some(sub => sub.name === input.args[0].toLowerCase())
			? completeChoices(input, ["default"])
			: null,
};
