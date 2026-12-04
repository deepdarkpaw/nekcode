import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadExtensions } from "../src/core/extensions/loader.ts";

it("supplies the TypeBox pi-ai view and all three TypeBox virtual modules to an external extension", async () => {
	const dir = mkdtempSync(join(tmpdir(), "nek-extension-schema-"));
	try {
		const entry = join(dir, "extension.ts");
		writeFileSync(
			entry,
			`import { Type, StringEnum, getModel, type Static, type TSchema } from '@earendil-works/pi-ai';
import { Type as HostType } from 'typebox'; import { Compile } from 'typebox/compile'; import { Value } from 'typebox/value';
export default function(pi) {
 const schema = Type.Object({ choice: StringEnum(['one','two']) });
 if (Type !== HostType || typeof getModel !== 'function' || !Compile(schema).Check({choice:'one'}) || Value.Check(schema,{choice:3})) throw Error('invalid extension schema view');
 pi.registerTool({name:'schema_probe',label:'fixture',description:'fixture',parameters:schema,execute:async()=>({content:[]})});
}`,
		);
		const result = await loadExtensions([entry], dir);
		expect(result.errors).toEqual([]);
		expect(result.extensions[0]?.tools.has("schema_probe")).toBe(true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
