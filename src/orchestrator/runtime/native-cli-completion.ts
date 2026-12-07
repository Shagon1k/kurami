import { captureNativeCompletedTurn } from "../integrations/codex/primary-diagnostic.ts";
import { transcriptBusy, transcriptWaitingOnApproval } from "./codex-terminal.ts";

/** Exact empty native layout; a generic prompt can contain owner-typed input. */
export function nativeCliHasEmptyPrompt(transcript: string): boolean {
  return !transcriptBusy(transcript) && !transcriptWaitingOnApproval(transcript) &&
    /(?:^|\n)[ \t]*─+[ \t]*\n[ \t]*› Ask Codex to do anything[ \t]*\n[ \t]*─+[ \t]*(?:\n[^›]*)?$/u.test(transcript.slice(-1_500));
}

/** Native receipts complement, never replace, an empty and inactive CLI pane. */
export function nativeCliTurnCompleted(
  transcript: string,
  sessionName: string,
  identity: {
    tmux_session_name: string | null;
    codex_thread_id: string | null;
    worktree_path: string | null;
  },
): boolean {
  if (!/^cx-[a-z0-9-]+$/u.test(sessionName) ||
      identity.tmux_session_name !== sessionName ||
      !identity.codex_thread_id || !identity.worktree_path ||
      !nativeCliHasEmptyPrompt(transcript)) return false;
  return captureNativeCompletedTurn(identity.codex_thread_id, identity.worktree_path) !== null;
}
