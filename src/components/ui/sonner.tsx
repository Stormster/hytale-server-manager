import { CircleCheck, Info, LoaderCircle, OctagonX, TriangleAlert } from "lucide-react";
import { useTheme } from "next-themes";
import { Toaster as Sonner } from "sonner";

type ToasterProps = React.ComponentProps<typeof Sonner>;

const Toaster = ({ ...props }: ToasterProps) => {
  const { theme = "system" } = useTheme();

  return (
    <Sonner
      theme={theme as ToasterProps["theme"]}
      className="toaster group"
      icons={{
        success: <CircleCheck className="h-4 w-4" />,
        info: <Info className="h-4 w-4" />,
        warning: <TriangleAlert className="h-4 w-4" />,
        error: <OctagonX className="h-4 w-4" />,
        loading: <LoaderCircle className="h-4 w-4 animate-spin" />,
      }}
      // Sonner injects its own unlayered CSS, which beats Tailwind 4's layered utilities, so
      // these classes are important (Tailwind 3 won on specificity alone).
      toastOptions={{
        classNames: {
          toast:
            "group toast group-[.toaster]:bg-card! group-[.toaster]:text-foreground! group-[.toaster]:border-input! group-[.toaster]:rounded-md! group-[.toaster]:shadow-lg!",
          description: "group-[.toast]:text-muted-foreground!",
          actionButton: "group-[.toast]:bg-primary! group-[.toast]:text-primary-foreground!",
          cancelButton: "group-[.toast]:bg-muted! group-[.toast]:text-muted-foreground!",
        },
      }}
      {...props}
    />
  );
};

export { Toaster };
