# lincode-plugin-hello

LinCode 独立 npm 包插件示例。

- 通过 `package.json` 中的 `lincodePlugin` 字段声明 `apiVersion: "1.0"`、`permissionTier: "readonly"`、`entry: "./index.mjs"`。
- 在宿主配置文件 `plugins.packages` 中配置 `"lincode-plugin-hello"`（并加入 `allowedPackages`）即可由 `package-loader` 自动校验并加载。
