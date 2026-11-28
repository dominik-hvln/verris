-- Paczka 137 (29.11.2026) – serwer WWW per węzeł na czas bety bez licencji LiteSpeed.
-- NULL = jak dotąd (VERRIS_WEBSERVER z manifestu floty); 'apache' | 'litespeed' = nadpisanie dla jednego węzła.
-- Migracja niczego nie zmienia na istniejących węzłach (kolumna pusta).

-- AlterTable
ALTER TABLE "Server" ADD COLUMN "serwerWww" TEXT;

-- AddCheckConstraint
ALTER TABLE "Server" ADD CONSTRAINT "Server_serwerWww_check" CHECK ("serwerWww" IS NULL OR "serwerWww" IN ('apache', 'litespeed'));
