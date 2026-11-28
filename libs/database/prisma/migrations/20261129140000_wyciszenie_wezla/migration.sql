-- Paczka 137 (29.11.2026) – sondy i SLA per węzeł, wyciszenie węzła testowego.
-- Migracja niczego nie zmienia na istniejących danych: nowe kolumny są puste albo false.

-- Wyciszenie węzła: do kiedy i dlaczego (ustawia ADMIN, audyt ADMIN_NODE_MUTED).
ALTER TABLE "Server" ADD COLUMN "wyciszonyDo" TIMESTAMP(3);
ALTER TABLE "Server" ADD COLUMN "wyciszeniePowod" TEXT;

-- Sonda węzła zakładana automatycznie (jedna na węzeł ACTIVE/MAINTENANCE).
ALTER TABLE "ServiceProbe" ADD COLUMN "automatyczna" BOOLEAN NOT NULL DEFAULT false;

-- Próbka z czasu wyciszenia – poza publiczną historią dostępności.
ALTER TABLE "ProbeSample" ADD COLUMN "wyciszona" BOOLEAN NOT NULL DEFAULT false;
