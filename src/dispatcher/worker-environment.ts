export function sanitizeWorkerEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(environment).filter(
      ([name]) => !name.startsWith("NOTION_") && !name.startsWith("FACTORY_NOTION_"),
    ),
  );
}
