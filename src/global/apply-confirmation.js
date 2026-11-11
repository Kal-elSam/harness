import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

export function isInteractiveTerminal(interactive = null) {
  if (interactive != null) return interactive;
  return Boolean(input.isTTY && output.isTTY);
}

export function shouldPromptApplyConfirmation({
  applying = true,
  dryRun = false,
  json = false,
  confirm = false,
  interactive = null
}) {
  if (!applying || dryRun || json || confirm) return false;
  return isInteractiveTerminal(interactive);
}

export function assertExplicitApplyConsent({
  applying = true,
  dryRun = false,
  json = false,
  yes = false,
  confirm = false,
  noPreflight = false,
  interactive = null,
  command
}) {
  if (!applying || dryRun || json) return;
  if (isInteractiveTerminal(interactive)) return;
  if (yes || confirm || noPreflight) return;

  throw new Error(
    `Non-interactive ${command} requires --yes, --confirm, or --no-preflight before applying managed changes.`
  );
}

/**
 * Raised by the readline prompt when the input ends (or is interrupted) before a line was read. The end of input is
 * never consent: callers treat it as a cancellation.
 */
export class PromptInputClosedError extends Error {
  constructor(message = "Input ended before an answer was read.") {
    super(message);
    this.name = "PromptInputClosedError";
    this.code = "INPUT_CLOSED";
  }
}

/**
 * True only for y or yes (any letter case, surrounding whitespace ignored), or for an empty line when the prompt shows
 * yes as its default. n, no, any other text and a missing answer are not consent.
 */
export function isAffirmativeAnswer(answer, { defaultYes = true } = {}) {
  if (typeof answer !== "string") return false;
  const normalized = answer.trim().toLowerCase();
  if (normalized === "") return defaultYes;
  return normalized === "y" || normalized === "yes";
}

/**
 * Asks the apply confirmation. With the default question (setup, sync and upgrade) the answer is strict: y, yes or an
 * empty line (the prompt shows [Y/n]) apply; n, no, any other text and the end of input cancel. A caller that passes
 * its own question keeps the earlier interpretation (everything except n and no applies) until its owner decides.
 */
export async function promptApplyConfirmation({
  command,
  createPrompt = createReadlinePrompt,
  question = null,
  strict = question === null
}) {
  const prompt = createPrompt();

  try {
    const answer = await prompt(
      question ?? `Apply managed changes for ${command}? [Y/n]: `
    );

    if (strict) return isAffirmativeAnswer(answer, { defaultYes: true });
    const normalized = answer.trim().toLowerCase();
    return !(normalized === "n" || normalized === "no");
  } catch (error) {
    if (strict && error instanceof PromptInputClosedError) return false;
    throw error;
  } finally {
    await prompt.close?.();
  }
}

export function createReadlinePrompt() {
  const rl = readline.createInterface({ input, output });
  let closed = false;
  let rejectPending = null;
  // readline never settles a pending question when the input ends or the user interrupts; surface that as an error.
  rl.on("close", () => {
    closed = true;
    rejectPending?.(new PromptInputClosedError());
  });
  const prompt = (question) => {
    if (closed) return Promise.reject(new PromptInputClosedError());
    return new Promise((resolve, reject) => {
      rejectPending = reject;
      rl.question(question).then(resolve, reject).finally(() => { rejectPending = null; });
    });
  };
  prompt.close = async () => rl.close();
  return prompt;
}
