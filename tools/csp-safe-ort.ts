// MV3 forbids `new Function`, which ORT's Emscripten glue uses to build embind method callers.
// This closure does what the generated source does: kind 0 calls, 1 calls a method, 2 constructs, 3 casts.
const METHOD_CALLER = `
function cspSafeMethodCaller(scope, kind) {
  const { toValue, getStringOrSymbol, toReturnWire, emval_returnValue } = scope;
  const readers = [];
  while (scope['argFromPtr' + readers.length]) readers.push(scope['argFromPtr' + readers.length]);
  return function (handle, methodName, destructorsRef, args) {
    const values = readers.map((read, i) => read(args + 8 * i));
    let result;
    if (kind === 0) result = (0, toValue(handle))(...values);
    else if (kind === 1) result = toValue(handle)[getStringOrSymbol(methodName)](...values);
    else if (kind === 2) result = new (toValue(handle))(...values);
    else result = values.at(-1);
    return toReturnWire ? emval_returnValue(toReturnWire, destructorsRef, result) : undefined;
  };
}
`;

export function removeDynamicEvaluation(name: string, glue: string): string {
  const generated = /(\w+)=\(new Function\(Object\.keys\((\w+)\),\w+\)\)\(\.\.\.Object\.values\(\2\)\)/g;
  const matches = [...glue.matchAll(generated)].length;
  const patched = glue.replace(generated, '$1=cspSafeMethodCaller($2,$1)') + METHOD_CALLER;
  if (matches !== 1 || patched.includes('new Function')) {
    throw new Error(`${name} changed: expected one generated method caller, found ${matches}`);
  }
  return patched;
}
