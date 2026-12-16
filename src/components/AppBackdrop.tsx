/**
 * The Hytale art behind the shell: a pre-softened, pre-darkened image (public/bg-backdrop.jpg,
 * no live filter). In the main shell only the translucent sidebar lets it through.
 */
export function AppBackdrop() {
  return (
    <div className="hytale-bg" aria-hidden="true">
      <div className="hytale-bg-image" />
    </div>
  );
}
