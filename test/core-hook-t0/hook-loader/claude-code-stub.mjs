// Minimal stand-in for the host module 'claude-code' (atom, read, update). Experimental T0 stub, not the host API.
export const atom = (key, initial, options) => ({ key, initial, options, value: structuredClone(initial) });
export const read = async (_$, state) => state.value;
export const update = async (_$, state, patch) => { state.value = patch(state.value); return state.value; };
