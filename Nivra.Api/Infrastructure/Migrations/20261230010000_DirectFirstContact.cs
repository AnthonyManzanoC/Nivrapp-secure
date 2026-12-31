using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;

namespace Nivra.Api.Infrastructure.Migrations;

[DbContext(typeof(NivraDbContext))]
[Migration("20261230010000_DirectFirstContact")]
public sealed class DirectFirstContactMigration : Migration
{
    protected override void Up(MigrationBuilder migrationBuilder)
    {
        // Never hide existing chats, even when all of their messages have expired.
        migrationBuilder.AddColumn<bool>(
            name: "awaiting_first_contact", schema: "public", table: "conversation_participants",
            type: "boolean", nullable: false, defaultValue: false);
    }

    protected override void Down(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.DropColumn(name: "awaiting_first_contact", schema: "public", table: "conversation_participants");
    }
}
