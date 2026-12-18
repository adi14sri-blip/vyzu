-- Anti-spam firewall, E2EE public key registry, and group-chat topics.

CREATE TYPE "RequestState" AS ENUM ('PENDING', 'ACCEPTED', 'BLOCKED');

ALTER TABLE "User" ADD COLUMN "e2eePublicKey" JSONB;

ALTER TABLE "Conversation" ADD COLUMN "requestState" "RequestState" NOT NULL DEFAULT 'ACCEPTED';

ALTER TABLE "Message" ADD COLUMN "topic" VARCHAR(40);
