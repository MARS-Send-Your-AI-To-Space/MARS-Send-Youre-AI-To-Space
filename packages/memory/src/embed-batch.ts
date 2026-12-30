import { join } from "node:path";
import { createNeuralEmbeddingProvider } from "./embeddings";

const provider = createNeuralEmbeddingProvider({
  localFilesOnly: true,
  cacheDir: join(import.meta.dir, "../models"),
});
const vectors = await provider.embed(JSON.parse(await Bun.stdin.text()));
await Bun.write(Bun.stdout, new Blob(vectors.map((v) => v.slice())));
