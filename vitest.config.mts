import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src"),
    },
  },
  // tsconfig 的 jsx: preserve 是给 Next.js SWC 用的；Vite 8 (oxc) 在 node 测试环境
  // 需显式指定 JSX 转换，否则 .tsx 无法解析（R4.4 组件覆盖率可见性）
  oxc: { jsx: { runtime: "automatic" } },
  test: {
    environment: "node",
    globals: true,
    include: ["tests/**/*.test.ts"],
    passWithNoTests: true,
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      include: ["src/lib/**", "src/app/api/**", "src/components/**"],
      // 阈值（R4.4 收紧）：全局接近当前实际水平（70/70/75/60，留少量余量），
      // 核心状态机与真实通信层按文件单独设线——全局宽松阈值曾让 provider.ts
      // 从 16% 掉到 0% 都不会让 CI 变红，盲区就是这么扩大的。
      thresholds: {
        global: { lines: 70, statements: 70, functions: 75, branches: 60 },
        // 87 行真实 fetch 通信代码：必须有真实实现层测试（vi.stubGlobal fetch）
        "src/lib/model/provider.ts": { lines: 90 },
        // R0 的死锁就藏在未覆盖分支里（半开放行/重开/释放入口）
        "src/lib/model/circuit.ts": { lines: 95, branches: 90 },
        // 第 5 轮新模块：缓存/租约/指标的降级与边界分支必须有直接覆盖
        "src/lib/cache.ts": { lines: 85 },
        "src/lib/concurrency.ts": { lines: 85 },
        "src/lib/metrics.ts": { lines: 85 },
        // 第 6 轮 R0/R2 新增分支（护栏写路径三态 / 排水冲刷）必须有直接覆盖
        "src/lib/stats.ts": { lines: 85 },
        "src/lib/lifecycle.ts": { lines: 75 },
        // 第 7 轮 R5：形状守卫的每个分支（损坏/残缺/宽容/往返）必须直接覆盖
        "src/lib/result-storage.ts": { lines: 90 },
        // 前端组件依赖浏览器环境（canvas/DOM），node 测试无法执行：
        // 纳入报告以求可见性（0% 一目了然），阈值单独设 0，不拖低全局线
        "src/components/**": { lines: 0, statements: 0, functions: 0, branches: 0 },
      },
    },
  },
});
