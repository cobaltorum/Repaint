import * as React from "react";
import { CheckIcon, MinusIcon } from "lucide-react";
import { Checkbox as CheckboxPrimitive } from "radix-ui";

import { cn } from "@/lib/Utils";

function Checkbox({ className, ...props }: React.ComponentProps<typeof CheckboxPrimitive.Root>) {
	return (
		<CheckboxPrimitive.Root
			data-slot="checkbox"
			className={cn(
				"peer relative grid size-5 shrink-0 place-content-center rounded-sm border border-line bg-secondary transition-[background-color,border-color,box-shadow] duration-150 outline-none pointer-coarse:after:absolute pointer-coarse:after:-inset-3 focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:border-primary data-[state=checked]:bg-primary data-[state=checked]:text-primary-foreground data-[state=indeterminate]:border-primary data-[state=indeterminate]:bg-primary data-[state=indeterminate]:text-primary-foreground",
				className
			)}
			{...props}
		>
			<CheckboxPrimitive.Indicator
				data-slot="checkbox-indicator"
				className="group grid place-content-center text-current duration-150 animate-in zoom-in-75 fade-in"
			>
				<CheckIcon
					className="size-3.5 group-data-[state=indeterminate]:hidden"
					strokeWidth={3}
				/>
				<MinusIcon
					className="hidden size-3.5 group-data-[state=indeterminate]:block"
					strokeWidth={3}
				/>
			</CheckboxPrimitive.Indicator>
		</CheckboxPrimitive.Root>
	);
}

export { Checkbox };
