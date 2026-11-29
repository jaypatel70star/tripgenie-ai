import TripGenieStudio from "@/components/TripGenieStudio";
import { getAuthenticatedUser } from "@/lib/auth";
import { getStorageMode } from "@/lib/db";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  const initialUser = await getAuthenticatedUser();
  const storageMode = getStorageMode();
  const isRenderCloud = Boolean(process.env.RENDER);
  return (
    <TripGenieStudio
      initialUser={initialUser}
      storageMode={storageMode}
      isRenderCloud={isRenderCloud}
    />
  );
}
