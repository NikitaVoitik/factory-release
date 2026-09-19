import { config as loadDotenv } from "dotenv";
import { createQaConfig } from "./config-values.js";

loadDotenv({ quiet: true });

export const qaConfig = createQaConfig();

export { createQaConfig };
