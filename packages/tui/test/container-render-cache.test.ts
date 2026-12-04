import assert from "node:assert";
import { describe, it } from "node:test";
import { Spacer } from "../src/components/spacer.ts";
import { type Component, Container } from "../src/tui.ts";

/** Returns the same array until `lines` is replaced; counts renders. */
class Lines implements Component {
	lines: string[];
	renders = 0;
	constructor(lines: string[]) {
		this.lines = lines;
	}
	render(): string[] {
		this.renders++;
		return this.lines;
	}
	invalidate(): void {}
}

describe("Container render cache", () => {
	it("returns the last joined array while children return the same arrays", () => {
		const container = new Container();
		const first = new Lines(["a", "b"]);
		const second = new Lines(["c"]);
		container.addChild(first);
		container.addChild(new Spacer(1));
		container.addChild(second);
		const lines = container.render(20);
		assert.deepStrictEqual(lines, ["a", "b", "", "c"]);
		assert.strictEqual(container.render(20), lines);
		assert.strictEqual(first.renders, 2, "children still render every time");

		second.lines = ["d"];
		const next = container.render(20);
		assert.notStrictEqual(next, lines);
		assert.deepStrictEqual(next, ["a", "b", "", "d"]);
		assert.notStrictEqual(container.render(10), next, "a new width joins again");
	});

	it("notices children added, removed, or replaced", () => {
		const container = new Container();
		const first = new Lines(["a"]);
		container.addChild(first);
		const lines = container.render(20);
		const added = new Lines(["b"]);
		container.addChild(added);
		assert.deepStrictEqual(container.render(20), ["a", "b"]);
		container.removeChild(added);
		assert.deepStrictEqual(container.render(20), ["a"]);
		container.children[0] = new Lines(["z"]);
		assert.deepStrictEqual(container.render(20), ["z"]);
		container.clear();
		assert.deepStrictEqual(container.render(20), []);
		assert.notStrictEqual(lines, container.render(20));
	});

	it("notices arrays changed in place by a child or by the caller", () => {
		const container = new Container();
		const child = new Lines(["a", "b"]);
		container.addChild(child);
		container.render(20);
		// A child changed the array it returned before.
		child.lines[1] = "B";
		assert.deepStrictEqual(container.render(20), ["a", "B"]);
		child.lines.push("c");
		assert.deepStrictEqual(container.render(20), ["a", "B", "c"]);

		// The caller changed the joined array (as a subclass decorating super.render() would).
		const joined = container.render(20);
		joined[0] = `>${joined[0]}`;
		joined.push("extra");
		assert.deepStrictEqual(container.render(20), ["a", "B", "c"]);
	});
});
