import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import type { ReactNode } from "react";

import { CodeForm, SignInFrame } from "@/components/Panel";
import { enterSignInCode, getStage } from "@/server/Auth";

export const Route = createFileRoute("/code")({
	beforeLoad: async () => {
		const stage = await getStage();

		if (stage === "ready") throw redirect({ to: "/" });
		if (stage !== "code") throw redirect({ to: "/login", search: { error: "expired" } });
	},
	component: Code
});

/**
 * The second sign-in step: the authenticator code.
 *
 * @returns The page.
 */
function Code(): ReactNode {
	const navigate = useNavigate();

	return (
		<SignInFrame title="Enter your code">
			<CodeForm
				submitLabel="Sign in"
				onCode={async code => {
					const isRight = await enterSignInCode({ data: { code } });
					if (isRight) await navigate({ to: "/", replace: true });

					return isRight;
				}}
			/>
		</SignInFrame>
	);
}
