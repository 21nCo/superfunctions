import { fileURLToPath } from "node:url";
import { searchfnAdapterVitestConfig } from "../adapter-contracts/adapter-vitest.config";

// Test against the Elasticsearch adapter source this adapter extends, without a prior dist build.
export default searchfnAdapterVitestConfig({
  resolve: {
    alias: {
      "@searchfn/adapter-elasticsearch": fileURLToPath(
        new URL("../adapter-elasticsearch/src/index.ts", import.meta.url),
      ),
    },
  },
});
