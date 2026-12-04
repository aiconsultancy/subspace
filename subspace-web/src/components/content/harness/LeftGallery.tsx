import { Link, useLocation } from "@tanstack/react-router";

/** Where a link from the gallery lands: says where, with a way back. */
export function LeftGallery() {
  const location = useLocation();

  return (
    <main className="p-6">
      <h1 className="text-xl font-semibold">Left the gallery</h1>
      <p data-testid="gallery-location">{location.pathname}</p>
      <Link to="/">Back to the gallery</Link>
    </main>
  );
}
