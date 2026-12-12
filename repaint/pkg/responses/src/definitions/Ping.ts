import { defineResponses } from "../responses/Define.js";

/** Configurable responses used by the ping command. */
export const PingResponseDefinitions = defineResponses({
	"ping.done": {
		label: "Ping Done",
		type: "normal",
		variables: {
			heartbeat: {
				type: "number",
				description: "The current gateway heartbeat latency in milliseconds.",
				example: 42
			},

			roundtrip: {
				type: "string",
				description: "The measured command roundtrip latency in milliseconds.",
				example: "18.42"
			}
		},
		default: {
			content: "Pong! Roundtrip took ${roundtrip}ms. Heartbeat: ${heartbeat}ms.",
			allowed_mentions: { parse: [] }
		}
	}
});
