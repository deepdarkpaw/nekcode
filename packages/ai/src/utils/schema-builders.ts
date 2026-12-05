import {
	type Annotations,
	obj,
	type Properties,
	type Schema,
	type Static,
	type StaticObject,
} from "@earendil-works/pi-schema";

/** Open object with the established provider wire order: type, required (if any), properties, annotations. */
export function openObject<const P extends Properties>(
	properties: P,
	annotations: Annotations<StaticObject<P>> = {},
): Schema<StaticObject<P>> {
	const shape = obj(properties, { open: true });
	return {
		type: "object",
		...(shape.required ? { required: shape.required } : {}),
		properties: shape.properties,
		...annotations,
	};
}

/** Keep the string type explicit: some providers inspect type even in a literal branch. */
export function stringLiteral<const V extends string>(value: V): Schema<V> {
	return { type: "string", const: value };
}

/** Text-keyed maps in existing configuration schemas use this pattern, not additionalProperties. */
export function stringRecord<S extends Schema>(value: S): Schema<Record<string, Static<S>>> {
	return { type: "object", patternProperties: { "^.*$": value } };
}
