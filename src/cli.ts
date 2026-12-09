import { readFileSync } from "node:fs";
import { Command } from "commander";
import { z } from "zod";

const packageInfo = z.object({
  name: z.string(),
  description: z.string(),
  version: z.string(),
}).parse(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")));

new Command()
  .name(packageInfo.name)
  .description(packageInfo.description)
  .version(packageInfo.version)
  .parse();
