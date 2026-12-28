-- Sign-in with Microsoft Entra External ID: entra_oid is the teacher's Entra
-- account id (the token's oid), set when their first Entra sign-in creates
-- them (backend/src/db/index.js teacherDb.resolveEntraTeacher). An Entra
-- teacher has no password here, so password_hash becomes NULL-able; teachers
-- on the old password sign-in keep theirs.
--
-- Apply to Azure SQL (as the Entra admin) before the backend that uses it
-- goes out. Safe to re-run.
IF OBJECT_ID(N'dbo.teachers', N'U') IS NULL
    THROW 50007, 'dbo.teachers is missing; apply the base schema first', 1;
GO
IF COL_LENGTH(N'dbo.teachers', N'entra_oid') IS NULL
    ALTER TABLE dbo.teachers ADD entra_oid NVARCHAR(36) NULL;
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'UX_teachers_entra_oid'
               AND object_id = OBJECT_ID(N'dbo.teachers'))
    CREATE UNIQUE INDEX UX_teachers_entra_oid ON dbo.teachers (entra_oid) WHERE entra_oid IS NOT NULL;
GO
IF EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID(N'dbo.teachers')
           AND name = N'password_hash' AND is_nullable = 0)
    ALTER TABLE dbo.teachers ALTER COLUMN password_hash NVARCHAR(100) NULL;
GO
