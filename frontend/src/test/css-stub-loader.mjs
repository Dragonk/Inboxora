// Test-only loader: component stylesheets are irrelevant in jsdom, and Node has no
// built-in `.css` import. Stub them as empty modules so components can be rendered.
export async function load(url, context, nextLoad) {
  if (url.endsWith('.css')) return { format: 'module', source: 'export default {};', shortCircuit: true };
  return nextLoad(url, context);
}
