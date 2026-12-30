// Asks dist/telegram-switch.js whether Astra should handle a Telegram message (see that file).
// Lazy and fail-open: with a broken or missing dist/, messages are handled as before.
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);

export default {
	id: "astra-telegram-switch",
	name: "Astra Telegram switch",
	description: "On Telegram, Astra answers only when switched on or addressed",
	register(api) {
		api.on("before_dispatch", (event) => {
			try {
				return require("../../dist/telegram-switch.js").decide(event);
			} catch (err) {
				console.error("[TelegramSwitch] unavailable:", String(err).slice(0, 200));
			}
		});
	},
};
