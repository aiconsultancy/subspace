import { PagePlaceholder } from "@/components/patterns/PagePlaceholder.tsx";

export function AwaitingAccessPage() {
  return (
    <PagePlaceholder
      title="Waiting for access"
      description="You are signed in. An administrator still needs to add you to an initiative."
    />
  );
}
