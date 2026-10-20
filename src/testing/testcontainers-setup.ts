import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { S3Client, CreateBucketCommand } from "@aws-sdk/client-s3";

/** One container of each kind belongs to the outer test runner; file workers inherit its endpoints. */

const POSTGRES_IMAGE = "pgvector/pgvector:pg16";
// minio/minio and quay.io/minio/minio were pulled from their registries in
// Sept 2026 (MinIO Community Edition went source-only) — see
// docs/architecture.md's note or https://github.com/bitnami/containers for
// context. bitnamilegacy/minio is the last publicly pullable MinIO image;
// unmaintained but fine for a throwaway test S3 endpoint. GenericContainer is
// used directly instead of @testcontainers/minio's MinioContainer helper
// because that helper hardcodes a `server --console-address :9001 /data`
// command this image's entrypoint script rejects ("Unable to initialize
// backend: file access denied") — the plain bitnamilegacy entrypoint already
// starts the server correctly from MINIO_ROOT_USER/PASSWORD env vars.
const MINIO_IMAGE = "bitnamilegacy/minio:2025.7.23-debian-12-r5";
const MINIO_PORT = 9000;
const MINIO_USER = "minioadmin";
const MINIO_PASSWORD = "minioadmin-test-only";
const TEST_BUCKET = "scenekiln-test";

let postgresPromise: Promise<StartedPostgreSqlContainer> | undefined;

/** Starts (once per process) a throwaway Postgres container and sets TEST_DATABASE_URL / DATABASE_URL for testPool()/config.ts to pick up. */
export async function ensureTestPostgres(): Promise<StartedPostgreSqlContainer | undefined> {
  if (process.env.TESTCONTAINERS_SHARED_RUN === "1") {
    if (!process.env.TEST_DATABASE_URL || !process.env.DATABASE_URL) throw new Error("Shared test Postgres endpoint missing");
    return undefined;
  }
  if (!postgresPromise) {
    postgresPromise = new PostgreSqlContainer(POSTGRES_IMAGE).withDatabase("scenekiln_test").start().then((container) => {
      const uri = container.getConnectionUri();
      // test-db.ts treats TEST_DATABASE_URL as the *template* database name,
      // never dialed directly by test code (see its doc comment) — same
      // contract as scripts/test-local.sh's `${url}_test` suffix.
      process.env.TEST_DATABASE_URL = `${uri}_test`;
      // config.ts requires DATABASE_URL at import time even for tests that
      // never open a connection through it (see test-unit.sh); point it at
      // the real container so any code path that does touch it also works.
      process.env.DATABASE_URL = uri;
      return container;
    });
  }
  return postgresPromise;
}

let minioPromise: Promise<StartedTestContainer> | undefined;

/** Starts (once per process) a throwaway MinIO container, creates the test bucket, and sets TEST_S3_* for s3-object-store.test.ts to pick up. */
export async function ensureTestMinio(): Promise<StartedTestContainer | undefined> {
  if (process.env.TESTCONTAINERS_SHARED_RUN === "1") {
    if (!["TEST_S3_ENDPOINT", "TEST_S3_BUCKET", "TEST_S3_ACCESS_KEY_ID", "TEST_S3_SECRET_ACCESS_KEY"].every((key) => process.env[key])) {
      throw new Error("Shared test MinIO endpoint missing");
    }
    return undefined;
  }
  if (!minioPromise) {
    minioPromise = new GenericContainer(MINIO_IMAGE)
      .withExposedPorts(MINIO_PORT)
      .withEnvironment({ MINIO_ROOT_USER: MINIO_USER, MINIO_ROOT_PASSWORD: MINIO_PASSWORD })
      .withWaitStrategy(Wait.forHttp("/minio/health/live", MINIO_PORT))
      .start()
      .then(async (container) => {
        const endpoint = `http://${container.getHost()}:${container.getMappedPort(MINIO_PORT)}`;
        const client = new S3Client({
          region: "us-east-1",
          endpoint,
          forcePathStyle: true,
          credentials: { accessKeyId: MINIO_USER, secretAccessKey: MINIO_PASSWORD },
        });
        await client.send(new CreateBucketCommand({ Bucket: TEST_BUCKET }));
        process.env.TEST_S3_ENDPOINT = endpoint;
        process.env.TEST_S3_BUCKET = TEST_BUCKET;
        process.env.TEST_S3_ACCESS_KEY_ID = MINIO_USER;
        process.env.TEST_S3_SECRET_ACCESS_KEY = MINIO_PASSWORD;
        return container;
      });
  }
  return minioPromise;
}
