import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { FlatCompat } from "@eslint/eslintrc";

const __dirname = dirname(fileURLToPath(import.meta.url));

const compat = new FlatCompat({
  baseDirectory: __dirname,
});

// ESLint 9 flat config（R4.4：next lint 已弃用，将于 Next.js 16 移除）。
// 规则集与原 .eslintrc.json 的 next/core-web-vitals + next/typescript 等价。
//
// 已知噪音警告：`next build` 会输出 "The Next.js plugin was not detected in your
// ESLint configuration"——实测规则是生效的（--print-config 显示 21 条 @next/*、
// 22 条 react/*、react-hooks/rules-of-hooks=[2]、exhaustive-deps=[1]，与
// next/core-web-vitals 等价），无害。
// TODO(Next 16 升级前)：改用官方 flat config 方案（直接引入 @next/eslint-plugin），
// 届时此警告可能升级为错误。
const eslintConfig = [
  {
    ignores: [
      ".next/**",
      "out/**",
      "node_modules/**",
      "coverage/**",
      "next-env.d.ts",
      "eslint.config.mjs",
    ],
  },
  ...compat.extends("next/core-web-vitals", "next/typescript"),
];

export default eslintConfig;
