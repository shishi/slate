# Run on Bun and generate the browser client from OpenAPI

Adopted by the Slate maintainers on 2026-08-28.

## Decision and rationale

Bun handles package management for the TypeScript workspaces, the server, development tools, and tests. Hono routes validate input and generate an OpenAPI 3.1 document from the same definitions. Orval generates the browser client from that document. React and Vite build the interface, which is served as an SPA that can start offline.

## Alternatives and consequences

Combining Node.js and Fastify with a handwritten client would require another runtime, and changes to the API and client would have to be managed separately. Sharing only TypeScript types would not validate input at run time and would leave no API specification for other languages.

The server uses Bun-specific APIs, so it requires Bun to run. When updating dependencies, check that Bun and the code generators remain compatible.

## Verification

When the API changes, regenerate the specification and client in the build and update both together with the route definitions. Verify with type checks, API tests, and browser operations against a real server.

For current behavior and procedures, see [Development and checks](../development.md).
