using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Nivra.Api.Infrastructure.Migrations
{
    /// <inheritdoc />
    public partial class MessageCursorIndexes : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateIndex(
                name: "IX_messages_history_cursor",
                schema: "public",
                table: "messages",
                columns: new[] { "ConversationId", "ServerReceivedAt", "Id" })
                .Annotation("Relational:Collation", new[] { null, null, "C" });

            migrationBuilder.CreateIndex(
                name: "IX_messages_sync_cursor",
                schema: "public",
                table: "messages",
                columns: new[] { "ServerReceivedAt", "Id" })
                .Annotation("Relational:Collation", new[] { null, "C" });
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropIndex(
                name: "IX_messages_history_cursor",
                schema: "public",
                table: "messages");

            migrationBuilder.DropIndex(
                name: "IX_messages_sync_cursor",
                schema: "public",
                table: "messages");
        }
    }
}
