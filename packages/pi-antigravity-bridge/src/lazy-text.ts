import type { Component, Text } from "@earendil-works/pi-tui";

let TextComponent: typeof Text | undefined;
let loading: Promise<typeof Text> | undefined;

export function loadText() {
	return loading ??= import("@earendil-works/pi-tui")
		.then(({ Text }) => TextComponent = Text)
		.catch((error) => {
			loading = undefined;
			throw error;
		});
}

export function renderText(text: string, redraw?: () => void): Component {
	if (TextComponent) return new TextComponent(text, 0, 0);
	let component: Text | undefined;
	void loadText().then((Text) => {
		component = new Text(text, 0, 0);
		redraw?.();
	}, () => {});
	return {
		render: (width) => component?.render(width) ?? [],
		invalidate: () => component?.invalidate(),
	};
}
