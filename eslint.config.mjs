import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/**", "coverage/**", ".vitest/**", "artifacts/**", "runs/**"] },
  ...tseslint.configs.recommended,
);
