-- Add Bluesky as a reportable external content source.

ALTER TYPE "ReportTargetType" ADD VALUE IF NOT EXISTS 'BLUESKY';
