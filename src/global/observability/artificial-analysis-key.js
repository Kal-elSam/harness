// Compatibility facade: all existing Artificial Analysis exports stay intact.
import { createKeyStore } from "./key-store.js";

export const AA_KEY_ENV = "ARTIFICIAL_ANALYSIS_API_KEY";
// The documented free endpoint, shared by the models reader and `aa-key check`.
export const AA_FREE_MODELS_URL = "https://artificialanalysis.ai/api/v2/language/models/free";
export const DISPLAY_KEY_PATH = "~/.harness/secrets/artificial-analysis.key";


export const {
  AaKeyError,
  redact,
  isWellFormedKey,
  aaKeyPaths,
  resolveArtificialAnalysisKey,
  describeKeyStatus,
  formatKeyStatusLines,
  formatSetupKeyLine,
  storedKeyKeptNotice,
  artificialAnalysisKeyDoctorCheck,
  storeKey,
  removeKey,
  checkKey,
  readKeyFromInput,
  runAaKeyCli
} = createKeyStore({
  envName: AA_KEY_ENV, fileName: "artificial-analysis.key", displayPath: DISPLAY_KEY_PATH,
  checkUrl: AA_FREE_MODELS_URL, providerName: "Artificial Analysis", command: "aa-key", errorName: "AaKeyError"
});
