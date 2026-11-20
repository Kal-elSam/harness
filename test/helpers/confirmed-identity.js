// A pass written since identity capture carries the identity the provider confirmed. Historical rows without one never certify a new
// admission (identityAdmitsOperationalProof), so a fixture that stands for a valid operational pass must carry this.
import { buildAttemptIdentity } from "../../src/global/intelligence/role-aptitude-evidence.js";

export function confirmedIdentity({ adapterId, modelId, probe }) {
  return buildAttemptIdentity({ requestedModelId: modelId, provider: adapterId, probeId: probe.probeId, probeVersion: probe.probeVersion,
    served: { servedModelId: modelId, identitySource: "provider_output" } });
}
