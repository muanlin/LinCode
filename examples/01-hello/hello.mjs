/**
 * LinCode - P0 练习：命令行问候程序
 * 
 * 对应 C 语言的 main(int argc, char *argv[]) 概念对照练习
 */

/**
 * 生成问候语（纯函数）
 * @param {string} name 
 * @returns {string}
 */
export function formatGreeting(name) {
  return `你好，${name}！`;
}

/**
 * 打印用法说明
 */
export function printUsage() {
  console.log("用法: node examples/01-hello/hello.mjs <你的名字>");
  console.log("示例: node examples/01-hello/hello.mjs 小林");
  console.log('      node examples/01-hello/hello.mjs "Lin Muan"');
}

/**
 * 命令行主入口逻辑
 * @param {string[]} argv 进程传入的命令行参数列表 (process.argv)
 */
export function main(argv) {
  // process.argv[0] 是 Node 解释器路径 (相当于 C 中的可执行程序环境)
  // process.argv[1] 是当前执行的脚本文件路径 (相当于 C 中的 argv[0])
  // process.argv[2] 起才是用户传入的第一个实际参数 (相当于 C 中的 argv[1])
  const name = argv[2];

  // 失败路径与分支检查：未传参数或参数为空字符串
  if (!name || name.trim() === "") {
    console.error("错误: 未提供名字。");
    printUsage();
    return 1;
  }

  // 正常路径：输出问候
  console.log(formatGreeting(name.trim()));
  return 0;
}

// 当直接通过 node 运行此文件时执行 main
const exitCode = main(process.argv);
if (exitCode !== 0) {
  process.exitCode = exitCode;
}
