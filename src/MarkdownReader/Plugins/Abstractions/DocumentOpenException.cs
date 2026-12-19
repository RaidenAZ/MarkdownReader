namespace MarkdownReader.Plugins.Abstractions;

public enum DocumentOpenErrorKind
{
    Generic,
    DrmProtected,
    CorruptArchive,
    SizeLimitExceeded,
    UnsupportedFormat
}

public sealed class DocumentOpenException : Exception
{
    public DocumentOpenErrorKind Kind { get; }
    public string UserTitle { get; }
    public string? BookTitle { get; }
    public string? BookAuthor { get; }

    public DocumentOpenException(
        DocumentOpenErrorKind kind,
        string userTitle,
        string message,
        string? bookTitle = null,
        string? bookAuthor = null,
        Exception? innerException = null)
        : base(message, innerException)
    {
        Kind = kind;
        UserTitle = userTitle;
        BookTitle = bookTitle;
        BookAuthor = bookAuthor;
    }
}
