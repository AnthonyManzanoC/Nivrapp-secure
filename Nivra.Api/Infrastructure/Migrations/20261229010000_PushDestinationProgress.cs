using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;

namespace Nivra.Api.Infrastructure.Migrations;

[DbContext(typeof(NivraDbContext))]
[Migration("20261229010000_PushDestinationProgress")]
public sealed class PushDestinationProgress : Migration
{
    protected override void Up(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.AddColumn<string>(name: "CompletedPushTokenIdsJson", schema: "public", table: "call_push_outbox",
            type: "text", nullable: false, defaultValue: "[]");
        migrationBuilder.AddColumn<DateTimeOffset>(name: "ProviderRejectedAt", schema: "public", table: "push_tokens",
            type: "timestamp with time zone", nullable: true);
    }

    protected override void Down(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.DropColumn(name: "ProviderRejectedAt", schema: "public", table: "push_tokens");
        migrationBuilder.DropColumn(name: "CompletedPushTokenIdsJson", schema: "public", table: "call_push_outbox");
    }
}
