/**
 * The Hytale art behind the shell: a pre-softened, pre-darkened image (public/bg-backdrop.jpg,
 * no live filter). It shows behind the whole shell: main has no page fill of its own.
 */
export function AppBackdrop() {
  return (
    <div className="hytale-bg" aria-hidden="true">
      <div className="hytale-bg-image" />
    </div>
  );
}
