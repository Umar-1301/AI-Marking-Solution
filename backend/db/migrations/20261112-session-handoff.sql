IF COL_LENGTH('dbo.lessons', 'session_submitted_at') IS NULL
    ALTER TABLE dbo.lessons ADD session_submitted_at DATETIME2(3) NULL;
GO

IF OBJECT_ID(N'dbo.lesson_uploads', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.lesson_uploads (
        lesson_id INT NOT NULL REFERENCES dbo.lessons(id),
        student_id INT NOT NULL REFERENCES dbo.students(id),
        blob_name NVARCHAR(300) NOT NULL,
        file_name NVARCHAR(255) NOT NULL,
        mime_type NVARCHAR(100) NOT NULL,
        size_bytes INT NOT NULL,
        page_count INT NOT NULL,
        uploaded_at DATETIME2(3) NOT NULL CONSTRAINT DF_lesson_uploads_uploaded_at DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_lesson_uploads PRIMARY KEY (lesson_id, student_id)
    );
END;
GO

-- Existing lessons with marking activity were already submitted before this
-- column existed. Preserve their ability to open feedback in Sessions.
UPDATE l
SET session_submitted_at = SYSUTCDATETIME()
FROM dbo.lessons AS l
WHERE l.session_submitted_at IS NULL
  AND (EXISTS (SELECT 1 FROM dbo.marking_jobs AS j WHERE j.lesson_id = l.id)
       OR EXISTS (SELECT 1 FROM dbo.marking_results AS r WHERE r.lesson_id = l.id));
GO
