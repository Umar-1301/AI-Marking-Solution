-- The local Luna batch's range (backend/scripts/run-luna-batch.mjs).
-- Local only: live marking never writes this column (the workers save
-- results through workers/SQL), so Azure SQL doesn't need this migration.
-- Existing marking and feedback columns remain unchanged; other rows have NULL.
IF OBJECT_ID(N'dbo.marking_results', N'U') IS NULL
    THROW 50004, 'dbo.marking_results is missing; apply the base schema first', 1;
GO

IF COL_LENGTH(N'dbo.marking_results', N'general_marking') IS NULL
BEGIN
    ALTER TABLE dbo.marking_results
    ADD general_marking NVARCHAR(MAX) NULL;
END;
GO
