-- Request limits (backend/src/config/limits.js): one row per counted request,
-- for a limit and who it is counted against (subject: "t:<teacher id>", or a
-- keyed hash of an IP or email, never the IP or email itself). A limit is
-- checked by counting its subject's rows inside the window under an update
-- lock (backend/src/db/index.js takeLimitSlot), so the limits hold across
-- backend replicas. Rows outside the window are deleted as each subject is
-- checked, and anything older than a day by limitDb.pruneExpired.
--
-- Also indexes classes.teacher_id and students.class_id, which the class and
-- student caps count under an update lock.
--
-- Apply to Azure SQL (as the Entra admin) before the backend that uses it
-- goes out. Safe to re-run.
IF OBJECT_ID(N'dbo.classes', N'U') IS NULL OR OBJECT_ID(N'dbo.students', N'U') IS NULL
    THROW 50006, 'dbo.classes or dbo.students is missing; apply the base schema first', 1;
GO
IF OBJECT_ID(N'dbo.request_limit_events', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.request_limit_events (
        id         BIGINT        IDENTITY(1,1) NOT NULL
            CONSTRAINT PK_request_limit_events PRIMARY KEY,
        limit_name NVARCHAR(40)  NOT NULL,
        subject    NVARCHAR(80)  NOT NULL,
        created_at DATETIME2(3)  NOT NULL
            CONSTRAINT DF_request_limit_events_created_at DEFAULT (SYSUTCDATETIME())
    );
END;
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_request_limit_events_subject'
               AND object_id = OBJECT_ID(N'dbo.request_limit_events'))
    CREATE INDEX IX_request_limit_events_subject
        ON dbo.request_limit_events (limit_name, subject, created_at);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_request_limit_events_created_at'
               AND object_id = OBJECT_ID(N'dbo.request_limit_events'))
    CREATE INDEX IX_request_limit_events_created_at ON dbo.request_limit_events (created_at);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_classes_teacher_id'
               AND object_id = OBJECT_ID(N'dbo.classes'))
    CREATE INDEX IX_classes_teacher_id ON dbo.classes (teacher_id);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_students_class_id'
               AND object_id = OBJECT_ID(N'dbo.students'))
    CREATE INDEX IX_students_class_id ON dbo.students (class_id);
GO
