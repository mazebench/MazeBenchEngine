import { codingLabel as previousLabel } from './all-code/capabilities.mjs';
import { modeLabels, protocolVersion, toolMode } from './v1.2/protocol.mjs';
export const codingMode = toolMode;
export const CODING_MODES = Object.keys(modeLabels);
import { supportsAnyLanguage as legacyAnyLanguage } from './all-code/capabilities.mjs';
export const supportsAnyLanguage = spec => spec?.protocol_version === protocolVersion || legacyAnyLanguage(spec);
export const isPrimeDirect = run => run?.provider === 'prime-agent' && ['prime-inference-direct-v1', 'prime-inference-direct-v2'].includes(run?.harness);
export const codingLabel = run => run?.protocol_version === protocolVersion || codingMode(run) === 'notes'
  ? modeLabels[codingMode(run)] : isPrimeDirect(run) || (run?.provider === 'prime-agent' && run?.coding_mode === 'off') ? 'Python off' : previousLabel(run);
