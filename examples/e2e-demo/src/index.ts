export const PACKAGE_NAME = '@mandate/example-e2e';

// ponytail: M5 才填五个剧本，这里先占位保证 pnpm demo:gateway 可执行
if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(`${PACKAGE_NAME}: demo scenarios land in M5`);
}
