# lincode-plugin-hello

这是一个标准的独立 npm 插件包示例（原生 `lincode/sdk` 风格），演示外部插件如何仅通过 `lincode/sdk` 向 LinCode 注册工具（`hello_npm_plugin`）与斜杠命令（`/hello-npm`）。

## 发布前校验

```bash
npm run plugin:check -- examples/lincode-plugin-hello
```

## 在宿主配置中启用

将本包安装到项目 `node_modules` 后，在应用配置（JSON 或 YAML）中将其加入 `registry.allowedPackages` 与 `plugins` 数组：

```yaml
registry:
  allowedPackages:
    - lincode-plugin-hello
  maxPermissionTier: readonly

plugins:
  # ...其他基础插件（如 tools / commands / policy-mode）
  - id: hello-npm
    packageName: lincode-plugin-hello
    config:
      greeting: "你好，独立插件"
```
