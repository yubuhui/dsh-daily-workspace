import { z } from 'zod';
import { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol/remote-info';

export const PACKAGE = '@local/dsh-daily-workspace';
export const Task = z.strictObject({
  version: z.literal(1), id: z.string(), title: z.string(), createdAt: z.string(), updatedAt: z.string(),
  archived: z.boolean(), requestId: z.string(), workspaceId: z.string().optional(), sessionId: z.string().optional(), path: z.string(),
});
const identity = z.strictObject({ id: z.string().min(1).max(128) });
const title = z.string().trim().min(1).max(200);
export const schemas = {
  list: [z.strictObject({ archived: z.enum(['exclude', 'include', 'only']).default('exclude') }), z.strictObject({ root: z.string(), tasks: z.array(Task) })],
  create: [z.strictObject({ requestId: z.string().min(1).max(128), title }), Task],
  open: [identity, Task],
  rename: [identity.extend({ title }), Task],
  archive: [identity.extend({ archived: z.boolean() }), Task],
  openFolder: [identity.extend({ section: z.enum(['root', 'inputs', 'work', 'outputs']) }), z.strictObject({ opened: z.literal(true) })],
};

const value = (name, schema) => ({ mode: 'strict', typeSymbol: `${PACKAGE}#${name}`, create: () => schema, jsonSchema: z.toJSONSchema(schema) });
export const REMOTE = createTypertRemoteInfo({
  package: PACKAGE,
  methods: Object.fromEntries(Object.entries(schemas).map(([method, [input, output]]) => {
    const codec = value(`${method}:input`, input);
    return [`dailyWorkspace/${method}`, {
      service: 'dailyWorkspace', invocation: { kind: 'direct' },
      parameters: [{ name: 'request', source: 'json', codec, strictCodec: codec }],
      result: value(`${method}:output`, output),
    }];
  })),
}, z);
