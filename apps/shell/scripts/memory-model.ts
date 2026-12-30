import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFile,
  mkdir,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import {
  DEFAULT_NEURAL_MODEL as model,
  DEFAULT_NEURAL_REVISION as revision,
} from "../../../packages/memory/src/embeddings";

const files = {
  "config.json":
    "7135149f7cffa1a573466c6e4d8423ed73b62fd2332c575bf738a0d033f70df7",
  "tokenizer.json":
    "da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0",
  "tokenizer_config.json":
    "9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3",
  "onnx/model_quantized.onnx":
    "afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1",
};

export async function stageMemoryModel(runtime: string, bun: string) {
  const memory = join(runtime, "packages", "memory");
  const destination = join(memory, "models", model, revision);
  await mkdir(join(destination, "onnx"), { recursive: true });
  for (const [file, hash] of Object.entries(files)) {
    const response = await fetch(
      `https://huggingface.co/${model}/resolve/${revision}/${file}`,
      { signal: AbortSignal.timeout(120_000) },
    );
    if (!response.ok)
      throw new Error(`Cannot fetch ${file}: ${response.status}`);
    const bytes = await response.bytes();
    if (createHash("sha256").update(bytes).digest("hex") !== hash)
      throw new Error(`Unexpected MiniLM digest for ${file}`);
    await writeFile(join(destination, file), bytes);
  }

  // Keep only the native CPU runtime for this installer, not web or other OS builds.
  async function packageRoot(name: string, from: string) {
    const root = dirname(dirname(await realpath(Bun.resolveSync(name, from))));
    const path = relative(runtime, root);
    if (!path || path.startsWith("..") || isAbsolute(path))
      throw new Error("Unexpected dependency outside staged workbench");
    return root;
  }
  const transformers = await packageRoot("@huggingface/transformers", memory);
  await copyFile(join(transformers, "LICENSE"), join(destination, "LICENSE"));
  const native = join(
    await packageRoot("onnxruntime-node", transformers),
    "bin",
    "napi-v3",
  );
  const web = await packageRoot("onnxruntime-web", transformers);
  await rm(join(web, "dist"), { recursive: true });
  async function keep(dir: string, name: string) {
    const entries = await readdir(dir);
    if (!entries.includes(name)) throw new Error(`Missing runtime: ${name}`);
    for (const entry of entries)
      if (entry !== name) await rm(join(dir, entry), { recursive: true });
  }
  await keep(native, process.platform);
  await keep(join(native, process.platform), process.arch);
  if (process.platform === "linux") {
    // The npm tarball duplicates the SONAME library under its full version.
    const linux = join(native, "linux", process.arch);
    for (const name of await readdir(linux)) {
      if (/^libonnxruntime\.so\.1\.\d+\.\d+$/.test(name))
        await rm(join(linux, name));
    }
  }
  await keep(join(transformers, "dist"), "transformers.node.mjs");
  execFileSync(
    join(runtime, bun),
    [
      "--no-env-file",
      "-e",
      `
    import { createDefaultEmbeddingProvider } from "./packages/memory/src/embeddings";
    await createDefaultEmbeddingProvider().primary.embed(["offline package probe"]);
  `,
    ],
    { cwd: runtime, stdio: "inherit" },
  );
}
