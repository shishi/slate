self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (
    url.origin !== self.location.origin ||
    url.pathname !== "/share-target" ||
    event.request.method !== "POST"
  )
    return;
  event.respondWith(
    (async () => {
      const form = await event.request.formData();
      const files = form
        .getAll("files")
        .filter((value) => value instanceof File);
      if (!files.length)
        return Response.redirect(
          new URL("/?share=empty", self.location.origin),
          303,
        );
      const receive = async () => {
        const cache = await caches.open("slate-shared-attachments");
        const id = crypto.randomUUID();
        for (const [index, file] of files.entries()) {
          await cache.put(
            new URL(`/__slate-shares/${id}/${index}`, self.location.origin),
            new Response(file, {
              headers: {
                "Content-Type": file.type || "application/octet-stream",
                "X-Slate-File-Name": encodeURIComponent(file.name),
              },
            }),
          );
        }
      };
      try {
        // Share reception writes local data too; serialize it against device erasure.
        if (navigator.locks)
          await navigator.locks.request(
            "slate-local-data-session",
            { mode: "shared" },
            receive,
          );
        else await receive();
        return Response.redirect(new URL("/", self.location.origin), 303);
      } catch {
        return Response.redirect(
          new URL("/?share=receive-failed", self.location.origin),
          303,
        );
      }
    })(),
  );
});
