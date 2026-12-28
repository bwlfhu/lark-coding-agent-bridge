// Existing desktop.json files describe placement, not consent to share a writer.
// Require an explicit process opt-in before exposing any Codex desktop entry point.
export function codexDesktopEnabled(): boolean {
  return process.env.LARK_CHANNEL_CODEX_DESKTOP_LINKS === '1';
}
