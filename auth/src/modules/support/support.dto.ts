import { ArrayMaxSize, ArrayMinSize, IsArray, IsString, IsUUID, IsIn, IsOptional, Matches, MinLength, MaxLength, IsBoolean } from 'class-validator';
import { SUPPORT_ABOUT, SUPPORT_APPS, SUPPORT_CATEGORIES, SUPPORT_STATUSES } from './support-policy';
export class CreateSupportDto {
 @IsUUID() requestId!: string;
 @IsIn(SUPPORT_CATEGORIES) category!: string;
 @IsString() @MinLength(3) @MaxLength(200) subject!: string;
 @IsString() @MinLength(10) @MaxLength(10000) body!: string;
 /** The site the person wrote from. */
 @IsOptional() @IsIn(SUPPORT_APPS) app?: string;
 /** What the message is about, such as `campaign:<id>`. Kept only if it belongs to the person. */
 @IsOptional() @Matches(SUPPORT_ABOUT) about?: string;
}
export class ReplySupportDto {
 @IsUUID() requestId!: string;
 @IsString() @MinLength(1) @MaxLength(10000) body!: string;
}
export class StaffReplySupportDto extends ReplySupportDto {
 @IsBoolean() internal!: boolean;
 /** Send the reply and mark the request solved together. */
 @IsOptional() @IsBoolean() solve?: boolean;
 /** The newest customer message on the staff member's screen. Needed to solve, so a newer one is never buried. */
 @IsOptional() @IsUUID() lastSeenMessageId?: string;
}
export class ReadSupportMessagesDto {
 @IsArray() @ArrayMinSize(1) @ArrayMaxSize(500) @IsUUID('4', { each: true })
 messageIds!: string[];
}
export class UpdateSupportDto {
 @IsOptional() @IsIn(SUPPORT_STATUSES) status?: string;
 @IsOptional() @IsIn(['low','medium','high','urgent']) priority?: string;
 @IsOptional() @IsUUID() assignedTo?: string;
 @IsOptional() @IsBoolean() unassign?: boolean;
 /** Assign to yourself, unless someone else already has it. */
 @IsOptional() @IsBoolean() take?: boolean;
}
export class SupportQueryDto {
 @IsOptional() @IsIn(SUPPORT_STATUSES) status?: string;
 @IsOptional() @IsIn(SUPPORT_CATEGORIES) category?: string;
 @IsOptional() @IsIn(['low','medium','high','urgent']) priority?: string;
 @IsOptional() @IsIn(['new','assigned','waiting','resolved','needs_reply','mine']) queue?: string;
 @IsOptional() @IsString() @MaxLength(40) search?: string;
 @IsOptional() @IsString() @MaxLength(6) offset?: string;
}
export class SearchSupportDto extends SupportQueryDto {
 /** A number, a full email address or words in the title. Sent in the body so an address never reaches a log. */
 @IsString() @MinLength(1) @MaxLength(255) text!: string;
}
