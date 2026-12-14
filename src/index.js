/**
 * dsh-context-kit bundle entrypoint.
 * Individual Cordis plugins are mounted via cordis.patch.yml using subpath exports:
 * - dsh-context-kit/context-monitor
 * - dsh-context-kit/handoff
 * - dsh-context-kit/go-guard
 */
export const name = "dsh-context-kit";
export const bundleName = "dsh-context-kit";
export const plugins = [
  "dsh-context-kit/context-monitor",
  "dsh-context-kit/handoff",
  "dsh-context-kit/go-guard"
];

export function apply() {}
