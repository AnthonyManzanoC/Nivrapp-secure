using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;

namespace Nivra.Api.Infrastructure.Migrations;

[DbContext(typeof(NivraDbContext))]
[Migration("20261215010000_ConversationInboxState")]
public sealed class ConversationInboxStateMigration : Migration
{
    protected override void Up(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.AddColumn<bool>(
            name: "inbox_marked_unread", schema: "public", table: "conversation_participants",
            type: "boolean", nullable: false, defaultValue: false);
        migrationBuilder.AddColumn<long>(
            name: "inbox_revision", schema: "public", table: "conversation_participants",
            type: "bigint", nullable: false, defaultValue: 0L);
    }

    protected override void Down(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.DropColumn(name: "inbox_marked_unread", schema: "public", table: "conversation_participants");
        migrationBuilder.DropColumn(name: "inbox_revision", schema: "public", table: "conversation_participants");
    }
}
