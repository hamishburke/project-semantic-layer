import esbuild from "esbuild";

await esbuild.build({
  entryPoints: ["src/cli/psl.ts"],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node18",
  outfile: "dist/psl.cjs",
  banner: { js: "#!/usr/bin/env node" },
  logLevel: "warning",
});
