/**
 * The build hash shared by the SDK, `__worker__.js`, `__runtime_sw__.js` and `__nn_relay__.html`.
 * The kernel compares it with the hash reported by workers and the SW to detect mismatched
 * artifacts (`ERR_ARTIFACT_MISMATCH`, 06 §10).
 */
export const NN_BUILD: string = __NN_BUILD__;
